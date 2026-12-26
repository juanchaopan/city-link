import type { BorderPortKind, EdgeDirection } from '@city-link/protocol';
import type { DemolishPreview, FacilityDemolishPreview } from '@city-link/sim';
import type { BorderDemolishImpact } from '../../game/border-preview';
import type { BorderPortDisplayItem } from '../../game/border-selectors';
import type { ReadonlyBuildStateSnapshot } from '../../game/build-controller';
import type { PriceBubbleModel } from './price-bubble-model';
import type { PreviewAnchor } from './price-bubble-view';

/** 从 G2 “去接上”进入的边界接线会话。 */
export interface BorderConnectSession {
  readonly port: BorderPortDisplayItem;
  readonly pairId: string;
  readonly edge: EdgeDirection;
  readonly kind: BorderPortKind;
  readonly cell: number;
}

export interface BorderPreviewSyncResult {
  readonly borderPriceOverride: PriceBubbleModel | null;
  readonly anchorOverride: PreviewAnchor | null;
}

export interface BuildHostBorderBridge {
  syncBorderSummaries(): void;
  openBorderPortBubble(
    port: BorderPortDisplayItem,
    options?: { readonly showFirstConnectGuide?: boolean },
  ): void;
  openBorderPortById(pairId: string, kind: BorderPortKind): boolean;
  enterConnectMode(port: BorderPortDisplayItem): void;
  getConnectSession(): BorderConnectSession | null;
  clearConnectSession(): void;
  handleBackFromBuild(): boolean;
  handleDiscardOrCancelStroke(): void;
  syncBuildPreview(snapshot: ReadonlyBuildStateSnapshot): BorderPreviewSyncResult;
  confirmBorderPreview(snapshot: ReadonlyBuildStateSnapshot, nowMs: number): boolean;
  evaluateDemolishImpact(
    preview: DemolishPreview,
    facilityPreview?: FacilityDemolishPreview | null,
  ): BorderDemolishImpact | null;
  confirmDemolishWithBorder(impact: BorderDemolishImpact | null, nowMs: number): boolean;
  findBorderPortForConstruction(
    constructionId: number,
  ): { readonly pairId: string; readonly kind: BorderPortKind } | null;
  cancelBorderConstruction(
    constructionId: number,
    portRef: { readonly pairId: string; readonly kind: BorderPortKind },
    nowMs: number,
  ): boolean;
  flyToPortAndOpenG2(params: {
    readonly pairId?: string;
    readonly kind?: BorderPortKind;
    readonly edge?: EdgeDirection;
    readonly cell?: number;
    readonly targetX?: number;
    readonly targetY?: number;
  }): void;
  onActiveBubbleCleared(): void;
  dispose(): void;
}
