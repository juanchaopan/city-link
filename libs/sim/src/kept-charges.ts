/** 取消工程时没有退的钱：留在哪一格、哪一层。 */

/** 不能退的钱留在哪一层；清林费留在占着这一格的路、铁轨或设施上。 */
export type KeptTileLayer =
  'normal_road' | 'ground_highway' | 'elevated_highway' | 'rail' | 'forest';

/** 取消工程时，因为别的线还在用而不能退的一格钱。 */
export interface KeptTileCharge {
  readonly tile: number;
  readonly amount: number;
  readonly layer: KeptTileLayer;
}
