type Side = 'LONG' | 'SHORT';

interface Signal {
	symbol: string;
	side: Side;
	stop: number;
	entry: number;
	take: number;
}

export function calcRR(s: Signal) {
	if (
		(s.side === 'LONG' && s.entry <= s.stop) ||
		(s.side === 'SHORT' && s.entry >= s.stop)
	) {
		throw new Error('Wrong Stop-Loss');
	}
	const risk = Math.abs(s.entry - s.stop);
	const reward = Math.abs(s.take - s.entry);

	return { risk, reward, rr: reward / risk };
}

const eth: Signal = {
	symbol: 'ETHUSD',
	side: 'LONG',
	entry: 1688,
	stop: 1680,
	take: 1664
};

const r = calcRR(eth);
console.log(
	`${eth.side} 
		${eth.symbol}: риск ${r.risk}, прибыль ${r.reward}, RR = ${r.rr.toFixed(2)}`
);
