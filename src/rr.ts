type Side = 'LONG' | 'SHORT';

interface Signal {
	symbol: string;
	side: Side;
	stop: number;
	entry: number;
	take: number;
}

export function calcRR(s: Signal) {
	const risk = Math.abs(s.entry - s.stop);
	const reward = Math.abs(s.take - s.entry);

	return { risk, reward, rr: reward / risk };
}

const eth: Signal = {
	symbol: 'ETHUSD',
	side: 'SHORT',
	entry: 1688,
	stop: 1697.5,
	take: 1664
};

const r = calcRR(eth);
console.log(
	`${eth.side} ${eth.symbol}: риск ${r.risk}, прибыль ${r.reward}, RR = ${r.rr.toFixed(2)}`
);
