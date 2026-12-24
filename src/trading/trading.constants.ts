import { OrderKind, PositionStatus } from '../generated/prisma/client';

export const ACTIVE_STATUSES: PositionStatus[] = ['PENDING', 'OPEN', 'TP1_HIT'];

/** Order statuses after which WEEX does not fill it any more */
export const ENDED = ['FILLED', 'CANCELED', 'REJECTED', 'EXPIRED'];

/** A take the bot is cancelling to close a part, till that part is closed */
export const CANCELING = 'CANCELING';

/** A stop may lose a little more than the risk, its price is rounded */
export const RISK_TOLERANCE = 1.1;

/** Skip reason of a signal the user opens by hand */
export const BY_HAND = 'not tradable via API, sent to open by hand';

export function clientId(positionId: number, kind: string) {
	return `cp${positionId}-${kind}-${Date.now().toString(36)}`;
}

/** The bot placed it, not the user */
export function isOurs(clientOrderId: string) {
	return /^cp\d+-/.test(clientOrderId);
}

/**
 * A row saved before the call to WEEX. While it has no exchangeOrderId the
 * monitor looks for the order on WEEX and tries again.
 */
export function plannedOrder(
	positionId: number,
	kind: OrderKind,
	qty: string,
	price?: string
) {
	const letter = kind === 'CLOSE' ? 'c' : 'b';
	return {
		positionId,
		kind,
		clientOrderId: clientId(positionId, letter),
		qty,
		price,
		status: 'NEW'
	};
}
