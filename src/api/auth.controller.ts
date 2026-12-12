import {
	Body,
	Controller,
	HttpCode,
	Post,
	UnauthorizedException
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ApiTags } from '@nestjs/swagger';
import { createHash, timingSafeEqual } from 'node:crypto';
import { AppConfig } from '../config/app.config';
import { LoginDto } from './dto';
import { Public } from './public.decorator';

const hash = (value: string) => createHash('sha256').update(value).digest();

@ApiTags('auth')
@Controller('auth')
export class AuthController {
	constructor(
		private readonly config: AppConfig,
		private readonly jwt: JwtService
	) {}

	@Public()
	@Post('login')
	@HttpCode(200)
	async login(@Body() body: LoginDto) {
		if (
			!timingSafeEqual(hash(body.password), hash(this.config.adminPassword))
		) {
			throw new UnauthorizedException('Wrong password');
		}
		return { accessToken: await this.jwt.signAsync({ sub: 'admin' }) };
	}
}
