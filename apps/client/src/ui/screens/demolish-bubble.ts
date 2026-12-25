/** 拆除气泡（D9、D9b）：选中了什么、会影响什么、能不能拆。 */

import type { BuildingType } from '@city-link/protocol';
import {
  BALANCE_CONFIG_V1,
  type DemolishPreview,
  type FacilityDemolishPreview,
  type ZoneOrBuildingDemolishPreview,
} from '@city-link/sim';
import { Container } from 'pixi.js';
import type { ReadonlyRoadRenderSnapshot } from '../../game/city-sim-bridge';
import { resolveCityFacilityName } from '../../game/transport-view';
import { createActionButton } from '../components';
import { createText } from '../text';
import { tokens } from '../tokens';
import {
  type BubbleContentResult,
  createBubbleTitle,
  resolveRoadFacilityLabel,
  resolveRoadGradeLabel,
  stopPointerDown,
} from './bubble-parts';

const { color, fontSize, size, space } = tokens;

const MIN_WIDTH = 204;
const FIRST_LINE_Y = 38;
const LINE_STEP = 24;

const BUILDING_TYPE_LABELS: Record<BuildingType, string> = {
  residential: '住宅',
  commercial: '商业',
  industrial: '工业',
  agricultural: '农业',
};

type Snapshot = ReadonlyRoadRenderSnapshot | null;

/** 按选中的段数写标题：一条路上选了两段也算两段，只选一段时写道路等级。 */
function resolveRoadDemolishTitle(
  sections: NonNullable<DemolishPreview['roadSections']>,
  snapshot: Snapshot,
): string {
  if (sections.length > 1) return `已选 ${String(sections.length)} 段路`;
  const road = snapshot?.roads.find(({ id }) => id === sections[0]?.roadId);
  return road ? resolveRoadGradeLabel(road.grade, road.elevated) : '路段';
}

function resolveBuildingDemolishTitle(ids: readonly number[], snapshot: Snapshot): string {
  if (ids.length > 1) return `已选 ${String(ids.length)} 栋楼`;
  const building = snapshot?.buildings.find(({ id }) => id === ids[0]);
  return `${building ? BUILDING_TYPE_LABELS[building.type] : '建筑'} + 分区`;
}

function resolveFacilityDemolishTitle(
  facilityIds: readonly number[],
  snapshot: Snapshot,
  facilityPreview?: FacilityDemolishPreview | null,
): string {
  if (facilityPreview?.valid && facilityPreview.facility) {
    return resolveCityFacilityName(facilityPreview.facility, BALANCE_CONFIG_V1);
  }
  if (facilityIds.length !== 1) return `已选 ${String(facilityIds.length)} 处设施`;
  const facility = snapshot?.facilities.find(({ id }) => id === facilityIds[0]);
  return facility
    ? resolveCityFacilityName(facility, BALANCE_CONFIG_V1)
    : resolveRoadFacilityLabel(undefined);
}

function resolveRailDemolishTitle(sectionCount: number): string {
  return sectionCount > 1 ? `已选 ${String(sectionCount)} 段铁轨` : '铁路线';
}

function resolveZoneOnlyDemolishTitle(
  zonePreview: ZoneOrBuildingDemolishPreview,
  snapshot: Snapshot,
): string {
  const { buildingIds, zoneTiles } = zonePreview;
  if (buildingIds.length === 0) return `取消分区 · ${String(zoneTiles.length)} 格`;
  const title = resolveBuildingDemolishTitle(buildingIds, snapshot);
  return buildingIds.length > 1 && zoneTiles.length > 0
    ? `${title} · ${String(zoneTiles.length)} 格分区`
    : title;
}

/** 选中的东西只有一类时写它的名字，混着几类时只写件数。 */
function resolveMixedDemolishTitle(
  preview: DemolishPreview,
  snapshot: Snapshot,
  zoneTileCount: number,
  facilityPreview?: FacilityDemolishPreview | null,
): string {
  const { buildingIds, facilityIds, roadSections = [], railSections = [] } = preview;
  const zoneCount = buildingIds.length === 0 ? zoneTileCount : 0;
  const counts = [
    roadSections.length,
    railSections.length,
    buildingIds.length,
    facilityIds.length,
    zoneCount,
  ];
  if (counts.filter((count) => count > 0).length !== 1) {
    return `已选 ${String(counts.reduce((sum, count) => sum + count, 0))} 项`;
  }
  if (buildingIds.length > 0) return resolveBuildingDemolishTitle(buildingIds, snapshot);
  if (roadSections.length > 0) return resolveRoadDemolishTitle(roadSections, snapshot);
  if (railSections.length > 0) return resolveRailDemolishTitle(railSections.length);
  return resolveFacilityDemolishTitle(facilityIds, snapshot, facilityPreview);
}

/** 选中的铁轨全被车站压着，一段都拆不了。 */
function isBlockedByStation(preview: DemolishPreview): boolean {
  return !preview.valid && (preview.blockingStationIds ?? []).length > 0;
}

/** 拆除气泡的标题。 */
export function resolveDemolishBubbleTitle(
  preview: DemolishPreview,
  snapshot: Snapshot,
  zonePreview?: ZoneOrBuildingDemolishPreview | null,
  facilityPreview?: FacilityDemolishPreview | null,
): string {
  const { roadSegmentIds, facilityIds, railSections = [] } = preview;
  const hasTransport = roadSegmentIds.length + facilityIds.length + railSections.length > 0;
  if (zonePreview?.valid && !hasTransport) {
    return resolveZoneOnlyDemolishTitle(zonePreview, snapshot);
  }
  if (isBlockedByStation(preview)) return resolveRailDemolishTitle(1);
  const zoneTileCount = zonePreview?.valid ? zonePreview.zoneTiles.length : 0;
  return resolveMixedDemolishTitle(preview, snapshot, zoneTileCount, facilityPreview);
}

function formatFacilityImpactLine(
  impact: NonNullable<FacilityDemolishPreview['impact']>,
): string | null {
  const parts: string[] = [];
  if (impact.affectedBuildingCount > 0) {
    parts.push(`🏠 影响 ×${String(impact.affectedBuildingCount)}`);
  }
  if (impact.affectedZoneTileCount > 0) {
    parts.push(`📐 ${String(impact.affectedZoneTileCount)} 格`);
  }
  if (impact.affectedPopulation > 0) parts.push(`👥 ${String(impact.affectedPopulation)}`);
  return parts.length > 0 ? parts.join('  ') : null;
}

function formatDemolishImpactLine(
  preview: DemolishPreview,
  zonePreview?: ZoneOrBuildingDemolishPreview | null,
  facilityPreview?: FacilityDemolishPreview | null,
): string | null {
  const facilityImpact = facilityPreview?.valid ? facilityPreview.impact : undefined;
  if (facilityImpact) return formatFacilityImpactLine(facilityImpact);
  const parts: string[] = [];
  const affectedBuildings = preview.disconnectedBuildingCount;
  const affectedPop = Math.max(preview.totalAffectedPopulation, zonePreview?.affectedCount ?? 0);
  if (affectedBuildings > 0) parts.push(`🏠 失路 ×${String(affectedBuildings)}`);
  if (affectedPop > 0) parts.push(`👥 ${String(affectedPop)}`);
  return parts.length > 0 ? parts.join('  ') : null;
}

/** 拆掉以后会暂停的线路，公交和地铁分开数。 */
function formatSuspendedLinesLine(preview: DemolishPreview, snapshot: Snapshot): string | null {
  const suspended = new Set(preview.suspendedTransitLineIds);
  if (suspended.size === 0 || !snapshot) return null;
  const lines = snapshot.transport.lists.transitLines.filter(({ id }) => suspended.has(id));
  const busCount = lines.filter(({ mode }) => mode === 'bus').length;
  const metroCount = lines.length - busCount;
  const parts: string[] = [];
  if (busCount > 0) parts.push(`${String(busCount)} 条公交线`);
  if (metroCount > 0) parts.push(`${String(metroCount)} 条地铁线`);
  return parts.length > 0 ? `会暂停 ${parts.join('、')}` : null;
}

function createDangerLine(name: string, text: string): ReturnType<typeof createText> {
  const line = createText(
    text,
    { fill: color.danger, fontSize: fontSize.caption, fontWeight: 'bold' },
    false,
  );
  line.label = name;
  return line;
}

/** 创建拆除气泡：标题、受影响的楼和人、会暂停的线路、红色“拆”按钮。 */
export function createDemolishBubbleContent(
  preview: DemolishPreview,
  snapshot: Snapshot,
  onConfirmDemolish: () => void,
  zonePreview?: ZoneOrBuildingDemolishPreview | null,
  facilityPreview?: FacilityDemolishPreview | null,
): BubbleContentResult {
  const title = createBubbleTitle(
    resolveDemolishBubbleTitle(preview, snapshot, zonePreview, facilityPreview),
  );
  title.label = 'demolish-bubble-title';
  const hasBlockingStation = (preview.blockingStationIds ?? []).length > 0;
  const lines = [
    ['demolish-impact-text', formatDemolishImpactLine(preview, zonePreview, facilityPreview)],
    ['demolish-suspended-lines-text', formatSuspendedLinesLine(preview, snapshot)],
    ['demolish-blocked-text', hasBlockingStation ? '先拆车站' : null],
  ] as const;
  const lineTexts = lines.flatMap(([name, text]) => (text ? [createDangerLine(name, text)] : []));

  const contentWidth = Math.max(title.width, ...lineTexts.map((line) => line.width));
  const width = Math.max(MIN_WIDTH, Math.ceil(contentWidth) + space.m * 2);
  const content = new Container();
  content.label = 'demolish-bubble-content';
  title.position.set(space.m, space.m);
  content.addChild(title);
  lineTexts.forEach((line, index) => {
    line.position.set(space.m, FIRST_LINE_Y + index * LINE_STEP);
    content.addChild(line);
  });

  const buttonY = FIRST_LINE_Y + lineTexts.length * LINE_STEP + 2;
  const canConfirm =
    preview.canConfirm || Boolean(zonePreview?.canConfirm) || Boolean(facilityPreview?.canConfirm);
  const confirmButton = createActionButton({
    label: '拆',
    variant: 'danger',
    width: width - space.m * 2,
    height: size.minTouch,
    fontSize: fontSize.title,
    disabled: !canConfirm,
    onPress: onConfirmDemolish,
  });
  confirmButton.label = 'demolish-confirm-button';
  confirmButton.position.set(space.m, buttonY);
  stopPointerDown(confirmButton);
  content.addChild(confirmButton);

  return { content, width, height: buttonY + size.minTouch + space.m };
}
