import 'dotenv/config';
import { execSync } from 'node:child_process';

/** The tests close trades and lift the pause, so they get their own database */
export default function setup() {
	const url = new URL(process.env['DATABASE_URL'] ?? '');
	url.pathname += '_e2e';
	process.env['DATABASE_URL'] = url.href;
	execSync('npx prisma migrate deploy', { stdio: 'inherit' });
}
