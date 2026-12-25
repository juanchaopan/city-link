/** 车的尺寸、速度和前后距离。长度的单位是世界像素，速度是每秒开多远。 */

/** 车的种类。 */
export type VehicleKind = 'car' | 'bus';

export const VEHICLE_LENGTH: Readonly<Record<VehicleKind, number>> = { car: 4.7, bus: 7.4 };
export const VEHICLE_WIDTH = 2.2;
/** 前后轮离车身中心多远，占车身半长的比例；越靠近车头车尾，转弯时车尾越不往外摆。 */
export const AXLE_SHARE = 0.95;
/** 车身最多占路面多宽（格），比四车道同向两条车道的间距窄一点，并排的车不碰上。 */
export const FOOTPRINT_WIDTH = 0.145;

/** 直路上开多快。 */
export const CRUISE_SPEED: Readonly<Record<VehicleKind, number>> = { car: 34, bus: 26 };
/** 转弯和绕环岛时最快开多快。 */
export const TURNING_SPEED = 22;
/** 每秒最多转多少弧度；急弯也不低于最慢的速度。 */
export const MAX_SPIN = 5;
export const MIN_TURNING_SPEED = 10;
export const ACCELERATION = 50;
export const BRAKING = 90;
/** 和前面的距离至少够开这么久（秒），越近开得越慢。 */
export const HEADWAY = 0.3;
/** 按空路算出过停车线的时间以后，再多留这么久；前面有车时会慢一点。 */
export const LINE_CROSSING_SLACK_MS = 400;

/** 停下时离前车多远。 */
export const MIN_GAP = 1.9;
/** 停下时离停车线多远；内侧车道停得靠后一点，右转的车身摆过来也碰不到。 */
export const STOP_LINE_GAP = { outer: 1.2, inner: 4.8 } as const;
/** 车尾离开路口这么远才算出了路口。 */
export const CLEAR_MARGIN = 1;
/** 车道比车长出这么多才开得进去。 */
export const LANE_ALLOWANCE = 2;
