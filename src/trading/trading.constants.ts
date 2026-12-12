import { PositionStatus } from '../generated/prisma/client';

export const ACTIVE_STATUSES: PositionStatus[] = ['PENDING', 'OPEN', 'TP1_HIT'];

export function clientId(positionId: number, kind: string) {
	return `cp${positionId}-${kind}-${Date.now().toString(36)}`;
}
